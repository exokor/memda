'use strict';

// Unit coverage for the internal-caller proof ("internal and sync-v2 routes require an
// internal-caller proof, not loopback alone").
//
// WHY. CTM's generic Memda proxy dials Memda from 127.0.0.1 and attaches CTM's own bearer on
// behalf of REMOTE callers, so "loopback + a valid bearer" cannot tell a direct token-holder call
// from a relayed one. The proof — an HMAC of the token under a fixed label — can: only a token
// holder computes it, and no proxy adds it.
//
// NO socket is opened, no server listens, no port is dialled: every request/response below is a
// plain object, and the loopback verdict comes from the REAL shared predicate applied to a fake
// socket (the same predicate the routes run). Tier: unit.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const provenance = require('@memda/shared/request-provenance');
const proofModule = require('@memda/shared/internal-caller-proof');
const canonicalProof = require('@memda/shared/internal-caller-proof');
const {
  handleModelProxyProvidersFeed,
  handleDelegateDefaultsFeed,
  handleProviderExport,
  INTERNAL_FEED_PATHS,
} = require('../http/model-proxy-providers');
const { authorizeV2Request, handleSyncApi } = require('../http/sync-api');
const { authorizePopulationRead, handlePopulationReadApi, ROUTE_PATH: POPULATION_ROUTE_PATH } = require('../http/population-read-api');
const auth = require('../http/auth');

const TOKEN = 'fixture-token';
const PROOF_HEADER = proofModule.INTERNAL_CALLER_PROOF_HEADER;
const PROOF = proofModule.internalCallerProof(TOKEN);

// ---------------------------------------------------------------------------------------------
// Fake request/response objects: the loopback-shape an on-box caller produces, with a rawHeaders
// list so the duplicated-header cases can be expressed exactly as the wire delivers them.
// ---------------------------------------------------------------------------------------------
function fakeReq({ headers = {}, rawHeaders, method = 'GET', remoteAddress = '127.0.0.1' } = {}) {
  const req = {
    method,
    headers: { host: '127.0.0.1:3457', ...headers },
    socket: { remoteAddress },
  };
  if (rawHeaders) req.rawHeaders = rawHeaders;
  return req;
}

function fakeRes() {
  const res = {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    ended: false,
    body: '',
    writeHead(status) { res.statusCode = status; res.headersSent = true; return res; },
    end(chunk) { if (chunk) res.body += String(chunk); res.ended = true; res.writableEnded = true; },
    once() { return res; },
    removeListener() { return res; },
    on() { return res; },
  };
  return res;
}

function bodyOf(res) {
  return res.body ? JSON.parse(res.body) : null;
}

// The three leaves' injected seams: a real loopback predicate, an available brain whose read is a
// stub, and the fixture token as the configured service token.
function feedDeps(overrides = {}) {
  return {
    isLoopbackRequest: provenance.isLoopbackRequest,
    brainAvailable: true,
    errorStatus: () => 500,
    token: TOKEN,
    readBrain: async () => [],
    readDefaults: () => [],
    ...overrides,
  };
}

function callFeed({ pathname, headers = {}, rawHeaders, token = TOKEN }) {
  const url = new URL(`http://127.0.0.1${pathname}`);
  const req = fakeReq({ headers, rawHeaders });
  const res = fakeRes();
  const deps = feedDeps({ token });
  const handled = handleModelProxyProvidersFeed(req, res, url, deps)
    || handleDelegateDefaultsFeed(req, res, url, deps)
    || handleProviderExport(req, res, url, deps);
  return { handled, res, url };
}

// ---------------------------------------------------------------------------------------------
// 1. The primitive.
// ---------------------------------------------------------------------------------------------
// The Memda-side twins were removed: Memda requires the single shared copy, so
// there is no second copy left to compare -- only the leaf's own shape is pinned.
test('the proof module is the single shared copy, and the provenance leaf stays require-free without it', () => {
  assert.equal(proofModule, canonicalProof, 'one module, one copy');
  assert.equal(typeof canonicalProof.internalCallerProof, 'function');
  const leaf = fs.readFileSync(require.resolve('@memda/shared/request-provenance'), 'utf8');
  assert.equal(/require\s*\(/u.test(leaf), false, 'request-provenance must stay a require-free pure leaf');
  assert.equal(provenance.internalCallerProof, undefined, 'the proof lives in its own module, not the leaf');
});

test('internalCallerProof is deterministic, token-bound and empty for an empty token', () => {
  assert.equal(PROOF, proofModule.internalCallerProof(TOKEN));
  assert.match(PROOF, /^[0-9a-f]{64}$/);
  assert.notEqual(PROOF, proofModule.internalCallerProof('another-token'));
  assert.notEqual(PROOF, proofModule.internalCallerProof(''));
  assert.equal(proofModule.internalCallerProof(''), '');
  assert.equal(proofModule.internalCallerProof(undefined), '');
  assert.equal(PROOF_HEADER, 'x-internal-caller-proof', 'brand-neutral header name');
});

test('hasInternalCallerProof: the right proof only, and never without a token', () => {
  const right = fakeReq({ headers: { [PROOF_HEADER]: PROOF }, rawHeaders: [PROOF_HEADER, PROOF] });
  assert.equal(proofModule.hasInternalCallerProof(right, TOKEN), true);
  assert.equal(proofModule.hasInternalCallerProof(right, ''), false, 'no configured token can match');
  assert.equal(proofModule.hasInternalCallerProof(right, undefined), false);

  assert.equal(proofModule.hasInternalCallerProof(fakeReq({ headers: { [PROOF_HEADER]: 'deadbeef' } }), TOKEN), false, 'wrong proof');
  assert.equal(proofModule.hasInternalCallerProof(fakeReq({ headers: { [PROOF_HEADER]: PROOF.slice(0, -1) } }), TOKEN), false, 'truncated proof');
  assert.equal(proofModule.hasInternalCallerProof(fakeReq({ headers: {} }), TOKEN), false, 'missing header');
  assert.equal(
    proofModule.hasInternalCallerProof(fakeReq({
      headers: { [PROOF_HEADER]: PROOF },
      rawHeaders: [PROOF_HEADER, PROOF, PROOF_HEADER, PROOF],
    }), TOKEN),
    false,
    'a duplicated raw header is invalid input, not a convenient pick',
  );
  assert.equal(proofModule.hasInternalCallerProof(fakeReq({ headers: { [PROOF_HEADER]: [PROOF] } }), TOKEN), false, 'an array value is invalid input');
});

// ---------------------------------------------------------------------------------------------
// 2. The three on-box leaves.
// ---------------------------------------------------------------------------------------------
const LEAVES = Object.values(INTERNAL_FEED_PATHS);

for (const pathname of LEAVES) {
  test(`${pathname}: loopback + bearer, no proof -> 403 internal_caller_proof_required`, () => {
    const { handled, res } = callFeed({ pathname, headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(handled, true, 'the leaf owns its path');
    assert.equal(res.statusCode, 403);
    assert.deepEqual(bodyOf(res), { error: 'internal_caller_proof_required' }, 'a constant body: no row, no key, no hint');
  });

  test(`${pathname}: a wrong or duplicated proof is refused the same way`, () => {
    const wrong = callFeed({ pathname, headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: 'deadbeef' } });
    assert.equal(wrong.res.statusCode, 403);
    assert.deepEqual(bodyOf(wrong.res), { error: 'internal_caller_proof_required' });

    const dup = callFeed({
      pathname,
      headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF },
      rawHeaders: [PROOF_HEADER, PROOF, PROOF_HEADER, PROOF],
    });
    assert.equal(dup.res.statusCode, 403);
    assert.deepEqual(bodyOf(dup.res), { error: 'internal_caller_proof_required' });
  });

  test(`${pathname}: an unconfigured token refuses even a well-formed proof (fail closed)`, () => {
    const { res } = callFeed({ pathname, headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF }, token: '' });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(bodyOf(res), { error: 'internal_caller_proof_required' });
  });

  test(`${pathname}: loopback + the proof passes the guard and reaches the brain read`, async () => {
    const { res } = callFeed({ pathname, headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF } });
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.notEqual(res.statusCode, 403, 'the proof gate is not what answered');
    if (pathname.endsWith('model-proxy-providers')) assert.deepEqual(bodyOf(res), { providers: [] });
    else if (pathname.endsWith('delegate-defaults')) assert.deepEqual(bodyOf(res), { ok: true, defaults: [] });
    else assert.deepEqual(bodyOf(res), { error: 'Provider not found' }, 'the export read ran: the stub row does not exist');
  });

  test(`${pathname}: an off-box socket is still refused as loopback_only, proof or not`, () => {
    const url = new URL(`http://127.0.0.1${pathname}`);
    const req = fakeReq({ headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF }, remoteAddress: '10.0.0.7' });
    const res = fakeRes();
    const deps = feedDeps();
    const handled = handleModelProxyProvidersFeed(req, res, url, deps)
      || handleDelegateDefaultsFeed(req, res, url, deps)
      || handleProviderExport(req, res, url, deps);
    assert.equal(handled, true);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(bodyOf(res), { error: 'loopback_only' }, 'the loopback refusal keeps its own error');
  });
}

test('the provider feed returns the projected row once the proof is present', async () => {
  const row = {
    id: 'fixture-row',
    name: 'fixture',
    type: 'anthropic',
    enabled: 1,
    api_key_encrypted: 'fixture-key',
    base_url: 'https://example.test',
  };
  const url = new URL(INTERNAL_FEED_PATHS.modelProxyProviders, 'http://127.0.0.1');
  const req = fakeReq({ headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF } });
  const res = fakeRes();
  handleModelProxyProvidersFeed(req, res, url, feedDeps({
    readBrain: async (method) => {
      if (method === 'listModelProviders') return [row];
      if (method === 'getModelProviderWithKey') return row;
      if (method === 'listWorkerRouteCapabilities') return [];
      return { metadata_status: 'unavailable' };
    },
  }));
  for (let turn = 0; turn < 20 && !res.ended; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(res.statusCode, 200);
  const body = bodyOf(res);
  assert.equal(Array.isArray(body.providers), true);
  assert.equal(body.providers.length, 1, 'the routable row reached the response through the read stub');
});

// ---------------------------------------------------------------------------------------------
// 3. The sync v2 gate (authorizeV2Request covers every /sync/v2/* leaf).
// ---------------------------------------------------------------------------------------------
test('authorizeV2Request: loopback + bearer without the proof is refused', () => {
  const verdict = authorizeV2Request(fakeReq({ headers: { authorization: `Bearer ${TOKEN}` } }), { MEMDA_API_TOKEN: TOKEN });
  assert.deepEqual(verdict, { ok: false, status: 403, error: 'internal_caller_proof_required' });
});

test('authorizeV2Request: loopback + bearer + proof is authorized', () => {
  const verdict = authorizeV2Request(
    fakeReq({ headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF } }),
    { MEMDA_API_TOKEN: TOKEN },
  );
  assert.deepEqual(verdict, { ok: true });
});

test('authorizeV2Request: a forwarding marker is not on-box even with a valid proof', () => {
  const verdict = authorizeV2Request(
    fakeReq({ headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF, 'x-forwarded-for': '198.51.100.7' } }),
    { MEMDA_API_TOKEN: TOKEN },
  );
  assert.deepEqual(verdict, { ok: false, status: 403, error: 'loopback_required' });
});

test('authorizeV2Request: bearer failures keep their own codes', () => {
  assert.deepEqual(
    authorizeV2Request(fakeReq({ headers: { [PROOF_HEADER]: PROOF } }), { MEMDA_API_TOKEN: TOKEN }),
    { ok: false, status: 401, error: 'memda_token_required' },
  );
  assert.deepEqual(
    authorizeV2Request(fakeReq({ headers: { authorization: 'Bearer nope', [PROOF_HEADER]: PROOF } }), { MEMDA_API_TOKEN: TOKEN }),
    { ok: false, status: 403, error: 'memda_token_invalid' },
  );
  assert.deepEqual(
    authorizeV2Request(fakeReq({ headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF } }), {}),
    { ok: false, status: 503, error: 'memda_token_unconfigured' },
  );
});

// ---------------------------------------------------------------------------------------------
// 4. Egress: the self-diagnosing local 401/403 — the refusal notice at Memda's
//    egress sites. Same contract as the CTM half: no status code moves, no check loosens, and a
//    request with no forwarding marker and a valid/absent Origin keeps its exact pre-change body.
//    (The canonical <-> vendored byte-identity of the leaf itself is asserted in section 1 above.)
// ---------------------------------------------------------------------------------------------
const PROXY_MESSAGE = "This request reached CTM through a proxy. Add localhost and 127.0.0.1 to your proxy client's bypass list.";

test('the vendored leaf exports the refusal-hint surface, and answers the same verdicts', () => {
  for (const name of ['originValueClass', 'proxyRefusalHint', 'proxyRefusalNotice']) {
    assert.equal(typeof provenance[name], 'function', name);
  }
  assert.equal(provenance.proxyRefusalNotice(fakeReq()), null);
  assert.deepEqual(
    provenance.proxyRefusalNotice(fakeReq({ headers: { 'x-forwarded-for': '1.2.3.4' } })),
    { hint: 'proxy_forwarding_headers', message: PROXY_MESSAGE },
  );
  // A REMOTE peer with a forwarding marker is never hinted: a prober learns nothing.
  assert.equal(provenance.proxyRefusalNotice(fakeReq({ headers: { 'x-forwarded-for': '1.2.3.4' }, remoteAddress: '8.8.8.8' })), null);
  assert.deepEqual(
    provenance.proxyRefusalNotice(fakeReq({ headers: { origin: 'null' } })),
    {
      hint: 'origin_invalid',
      origin: 'null',
      message: 'The browser sent an invalid Origin header (null). Open CTM directly at http://localhost:3457/ rather than through a proxy or sandboxed page.',
    },
  );
});

test('memda auth: the invalid-Origin 403 keeps its status and names the Origin class', () => {
  const res = fakeRes();
  assert.equal(auth.rejectInvalidOriginRequest(fakeReq({ headers: { origin: 'null' } }), res), true);
  assert.equal(res.statusCode, 403);
  assert.deepEqual(bodyOf(res), {
    error: 'origin_not_allowed',
    hint: 'origin_invalid',
    origin: 'null',
    message: 'The browser sent an invalid Origin header (null). Open CTM directly at http://localhost:3457/ rather than through a proxy or sandboxed page.',
  });
});

test('memda auth: a valid or absent Origin is still not refused here (nothing added)', () => {
  const valid = fakeRes();
  assert.equal(auth.rejectInvalidOriginRequest(fakeReq({ headers: { origin: 'http://localhost:3457' } }), valid), false);
  assert.equal(valid.statusCode, 0);
  assert.equal(valid.body, '');

  const absent = fakeRes();
  assert.equal(auth.rejectInvalidOriginRequest(fakeReq(), absent), false);
  assert.equal(absent.statusCode, 0);
});

test('provider leaves: a forwarded loopback caller is refused with the proxy hint', () => {
  // The SAME predicate the leaves run (deps.isLoopbackRequest is the real one here), so the
  // combination that produces the hint is the one the route itself sees.
  for (const pathname of LEAVES) {
    const { res } = callFeed({ pathname, headers: { authorization: `Bearer ${TOKEN}`, [PROOF_HEADER]: PROOF, 'x-forwarded-for': '1.2.3.4' } });
    assert.equal(res.statusCode, 403, pathname);
    assert.deepEqual(bodyOf(res), { error: 'loopback_only', hint: 'proxy_forwarding_headers', message: PROXY_MESSAGE }, pathname);
  }
});

test('sync-api v2: the loopback_required 403 carries the hint, and is byte-identical off-box', async () => {
  const url = new URL('http://localhost/api/memda/sync/v2/vector');
  const proxied = fakeRes();
  await handleSyncApi(fakeReq({ headers: { 'x-forwarded-for': '1.2.3.4' } }), proxied, url, { env: {} });
  assert.equal(proxied.statusCode, 403);
  assert.deepEqual(bodyOf(proxied), { ok: false, error: 'loopback_required', hint: 'proxy_forwarding_headers', message: PROXY_MESSAGE });

  const offBox = fakeRes();
  await handleSyncApi(fakeReq({ remoteAddress: '8.8.8.8' }), offBox, url, { env: {} });
  assert.equal(offBox.statusCode, 403);
  assert.equal(offBox.body, JSON.stringify({ ok: false, error: 'loopback_required' }));
});

test('population-read: the loopback_required 403 carries the hint, and is byte-identical off-box', async () => {
  const url = new URL(POPULATION_ROUTE_PATH, 'http://localhost');
  const proxied = fakeRes();
  await handlePopulationReadApi(fakeReq({ method: 'POST', headers: { 'x-forwarded-for': '1.2.3.4' } }), proxied, url, { env: {} });
  assert.equal(proxied.statusCode, 403);
  assert.deepEqual(bodyOf(proxied), { ok: false, code: 'loopback_required', hint: 'proxy_forwarding_headers', message: PROXY_MESSAGE });

  const offBox = fakeRes();
  await handlePopulationReadApi(fakeReq({ method: 'POST', remoteAddress: '8.8.8.8' }), offBox, url, { env: {} });
  assert.equal(offBox.statusCode, 403);
  assert.equal(offBox.body, JSON.stringify({ ok: false, code: 'loopback_required' }));
});

test('verdicts: authorizeV2Request and authorizePopulationRead keep their exact shapes', () => {
  // The hint rides on the BODY, never on the auth decision: these verdicts are what every caller
  // deep-equals, and they must stay byte-for-byte what they were.
  assert.deepEqual(
    authorizeV2Request(fakeReq({ headers: { 'x-forwarded-for': '198.51.100.7' } }), { MEMDA_API_TOKEN: 'tok' }),
    { ok: false, status: 403, error: 'loopback_required' },
  );
  assert.deepEqual(
    authorizePopulationRead(fakeReq({ headers: { 'x-forwarded-for': '198.51.100.7' } }), { MEMDA_API_TOKEN: 'tok' }),
    { ok: false, status: 403, code: 'loopback_required' },
  );
});
